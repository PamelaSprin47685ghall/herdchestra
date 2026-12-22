import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BlogStation } from "../../src/core/station/blog-station.mjs";
import { blogFilePath, createBlogPorts, loadBlogFile } from "../../src/host/blog-store.mjs";

let seq = 0;
function makeStation() {
	seq += 1;
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "herd-todo-blog-"));
	const blogId = `todo-blog-${process.pid}-${Date.now()}-${seq}`;
	const file = blogFilePath(dir, blogId);
	const broadcasts = [];
	const station = new BlogStation({
		blogId,
		restored: loadBlogFile(file),
		ports: {
			...createBlogPorts(file),
			broadcastToSolvers: (change, sourceKey) => broadcasts.push({ change, sourceKey }),
		},
	});
	return { station, file, broadcasts };
}

describe("BlogStation BlogHindsight contract", () => {
	test("validateHindsight requires keep ids and non-empty Q&A entries", () => {
		const { station } = makeStation();
		expect(station.validateHindsight({ keep: [], append: [] })).toMatchObject({ ok: true });
		const invalid = [
			undefined,
			null,
			{},
			{ keep: [] },
			{ append: [] },
			{ keep: "1", append: [] },
			{ keep: [0], append: [] },
			{ keep: [], append: [{ q: "", a: "answer" }] },
			{ keep: [], append: [{ q: "question", a: "   " }] },
			{ keep: [], append: ["q"] },
		];
		for (const value of invalid) {
			const verdict = station.validateHindsight(value);
			expect(verdict.ok, `must reject ${JSON.stringify(value)}`).toBe(false);
		}
	});

	test("applyHindsight appends multiple entries, drops omitted active entries, broadcasts to solvers, and exposes activeDirectory", () => {
		const { station, file, broadcasts } = makeStation();
		const first = station.applyHindsight(
			{
				keep: [],
				append: [
					{ q: "Q1", a: "A1" },
					{ q: "Q2", a: "A2" },
				],
			},
			{ sourceKey: "session-a" },
		);
		expect(first.ok).toBe(true);
		expect(station.activeEntries().map((entry) => ({ id: entry.id, q: entry.q }))).toEqual([
			{ id: 1, q: "Q1" },
			{ id: 2, q: "Q2" },
		]);
		expect(station.get(1)).toMatchObject({ id: 1, a: "A1" });
		expect(loadBlogFile(file).entries.map((entry) => [entry.id, entry.removed])).toEqual([
			[1, false],
			[2, false],
		]);

		const directory = station.activeDirectory();
		expect(Array.isArray(directory)).toBe(true);
		const directoryText = JSON.stringify(directory);
		expect(directoryText).toContain("Q1");
		expect(directoryText).toContain("Q2");
		expect(directoryText).toContain("1");
		expect(directoryText).toContain("2");

		const second = station.applyHindsight(
			{ keep: [1], append: [{ q: "Q3", a: "A3" }] },
			{ sourceKey: "session-b" },
		);
		expect(second.ok).toBe(true);
		expect(station.activeEntries().map((entry) => ({ id: entry.id, q: entry.q }))).toEqual([
			{ id: 1, q: "Q1" },
			{ id: 3, q: "Q3" },
		]);
		expect(station.get(2)).toBeNull();
		expect(station.get(3)).toMatchObject({ id: 3, q: "Q3", a: "A3" });

		expect(broadcasts.length).toBeGreaterThan(0);
		expect(broadcasts.every((item) => item.sourceKey === "session-a" || item.sourceKey === "session-b")).toBe(true);
		expect(broadcasts.some((item) => item.sourceKey === "session-a" && JSON.stringify(item.change).includes("Q1"))).toBe(true);
		expect(broadcasts.some((item) => item.sourceKey === "session-b" && item.change?.op === "drop" && item.change?.id === 2)).toBe(true);
		expect(broadcasts.some((item) => item.sourceKey === "session-b" && item.change?.op === "append" && item.change?.id === 3)).toBe(true);

		const noChange = station.applyHindsight({ keep: [1, 3], append: [] }, { sourceKey: "session-c" });
		expect(noChange.ok).toBe(true);
		expect(station.activeEntries().map((entry) => entry.id)).toEqual([1, 3]);
		expect(station.nextId).toBe(4);
	});

	test("invalid or unknown keep/append is rejected before any mutation or broadcast", () => {
		const { station, broadcasts } = makeStation();
		expect(
			station.applyHindsight(
				{ keep: [], append: [{ q: "Q1", a: "A1" }, { q: "Q2", a: "A2" }] },
				{ sourceKey: "s1" },
			).ok,
		).toBe(true);

		const beforeEntries = station.activeEntries();
		const beforeNextId = station.nextId;
		const beforeBroadcastCount = broadcasts.length;

		for (const bad of [
			{ keep: [999], append: [] },
			{ keep: [1], append: [{ q: "Good", a: "A" }, { q: "", a: "bad" }] },
			{ keep: [1], append: [{ q: "Good", a: "A" }, { q: "Q", a: "   " }] },
			{ keep: [], append: "not-an-array" },
		]) {
			const result = station.applyHindsight(bad, { sourceKey: "bad" });
			expect(result.ok).toBe(false);
			expect(station.activeEntries()).toEqual(beforeEntries);
			expect(station.nextId).toBe(beforeNextId);
			expect(broadcasts.length).toBe(beforeBroadcastCount);
		}
	});

	test("omitting an active id drops it in place and broadcasts the drop with sourceKey", () => {
		const { station, broadcasts } = makeStation();
		station.applyHindsight(
			{ keep: [], append: [{ q: "Q1", a: "A1" }, { q: "Q2", a: "A2" }] },
			{ sourceKey: "s1" },
		);
		const beforeDrop = broadcasts.length;
		const result = station.applyHindsight({ keep: [1], append: [] }, { sourceKey: "session-drop" });
		expect(result.ok).toBe(true);
		expect(station.activeEntries().map((entry) => entry.id)).toEqual([1]);
		expect(station.get(2)).toBeNull();
		expect(broadcasts.length).toBeGreaterThan(beforeDrop);
		expect(
			broadcasts
				.slice(beforeDrop)
				.some((item) => item.sourceKey === "session-drop" && item.change?.op === "drop" && item.change?.id === 2),
		).toBe(true);
	});
});
