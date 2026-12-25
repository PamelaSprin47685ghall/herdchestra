import { describe, expect, test } from "bun:test";
import { buildTurnGroupsResumable } from "../../web/src/lib/build-steps";
import { buildTurnPages, turnBookmarks, turnScrollTarget } from "../../web/src/lib/turn-pages";
import {
	describeFold,
	expandRow,
	foldBetween,
	foldBlockers,
	foldMark,
	groupedBookmarks,
	readFolds,
	resolveSelection,
	saveFolds,
	turnRangeLabel,
	visibleTurnRows,
} from "../../web/src/lib/turn-folding";

function turns(first = 11, last = 18, options = {}) {
	const messages = [];
	if (options.fragment) messages.push({ id: "orphan", role: "assistant", text: "上一轮的尾声" });
	for (let n = first; n <= last; n++) {
		messages.push({
			id: "prompt-" + n, role: "user", steering: n === 15, text: "问 " + n,
			blocks: n === 14 ? [{ type: "image", alt: "附件" }] : undefined,
		});
		if (n !== options.waiting) messages.push({
			id: "answer-" + n, role: "assistant", isError: n === options.error,
			blocks: [{ type: "text", text: n === 16 ? "测试失败" : "答 " + n }],
		});
	}
	return buildTurnPages(buildTurnGroupsResumable(messages, null).groups);
}

const ids = (...numbers) => new Set(numbers.map((n) => "prompt-" + n));
const none = new Map();

describe("whole replies and ranges", () => {
	test("gutter includes both endpoints in either direction and allows adjacent turns", () => {
		const pages = turns();
		const previous = ids(11, 14, 18);
		const result = foldBetween(pages, previous, none, 5, 2, "gutter");
		expect(result.next).toEqual(ids(11, 13, 14, 15, 16, 18));
		expect(result).toEqual(foldBetween(pages, previous, none, 2, 5, "gutter"));
		expect(foldBetween(pages, ids(), none, 4, 3, "gutter").next).toEqual(ids(14, 15));
		expect(foldBetween(pages, ids(), none, 3, 3, "gutter")).toBeNull();
		expect(previous).toEqual(ids(11, 14, 18));
	});

	test("preview and commit agree on inclusive rows, protected turns and open comparison endpoints", () => {
		const pages = turns(11, 18, { error: 14 });
		const blocked = foldBlockers(pages, ids(12), false, false);
		for (const source of ["gutter", "rail"]) {
			const range = { source, from: 17, to: 12 };
			const marks = pages.map((page, i) => foldMark(range, i + 11, blocked.has(page.id)));
			expect(marks).toEqual([
				undefined, source === "rail" ? "keep" : "skip", "fold", "skip",
				"fold", "fold", source === "rail" ? "keep" : "fold", undefined,
			]);
			const expected = pages.filter((_, i) => marks[i] === "fold").map((page) => page.id);
			expect(foldBetween(pages, ids(12, 14, 17), blocked, 6, 1, source).next).toEqual(new Set(expected));
			expect(describeFold(range)).toContain(source === "rail" ? "13–16" : "12–17");
		}
		expect(describeFold({ source: "rail", from: 15, to: 14 })).toContain("相邻");
		expect(describeFold({ source: "rail", from: 15, to: 13 })).toContain("第 14 轮");
		expect(foldMark(null, 15)).toBeUndefined();
	});

	test("nothing is folded initially, reverse selection opens both endpoints and keeps unrelated folds", () => {
		const pages = turns();
		const previous = ids(11, 12, 17, 18);
		expect(visibleTurnRows(pages, new Set(), none).rows).toHaveLength(8);
		const result = foldBetween(pages, previous, none, 6, 1);
		expect(result.first).toBe(1);
		expect(result.next).toEqual(ids(11, 13, 14, 15, 16, 18));
		expect(result).toEqual(foldBetween(pages, previous, none, 1, 6));
		expect(previous).toEqual(ids(11, 12, 17, 18));
	});

	test("one folded row creates one range bookmark and retains attachment and steer hints", () => {
		const pages = turns();
		const folded = foldBetween(pages, new Set(), none, 1, 6).next;
		const view = visibleTurnRows(pages, folded, none);
		expect(view.rowByPage).toEqual([0, 1, 2, 2, 2, 2, 3, 4]);
		expect(view.rows[2]).toEqual({ first: 2, last: 5, folded: true, steering: true, attachments: true, failed: false });
		const rail = groupedBookmarks(pages, view.rows, 10);
		expect(rail.slice(10).map((b) => turnRangeLabel(b.first, b.last))).toEqual(["11", "12", "13–16", "17", "18"]);
		expect(rail[12].folded).toBe(true);
		expect(rail[13].page.id).toBe("prompt-17");
		expect(view.hidden).toEqual(ids(13, 14, 15, 16));
	});

	test("opening a range restores only its own bookmarks, keeping the other groups and their numbers", () => {
		const pages = turns();
		const folded = ids(11, 13, 14, 15, 16, 18);
		const view = visibleTurnRows(pages, folded, none);
		const rail = groupedBookmarks(pages, view.rows, 10);
		const range = rail.find((item) => item.first === 13);
		const next = expandRow(pages, folded, view.rows[view.rowByPage[range.first - 11]]);
		expect(next).toEqual(ids(11, 18));
		expect(folded).toEqual(ids(11, 13, 14, 15, 16, 18));
		const restored = groupedBookmarks(pages, visibleTurnRows(pages, next, none).rows, 10);
		expect(restored.slice(10).map((item) => item.first)).toEqual([11, 12, 13, 14, 15, 16, 17, 18]);
		expect(restored.filter((item) => item.folded).map((item) => item.first)).toEqual([11, 18]);
	});

	test("a protected turn separates two groups in both transcript and bookmarks", () => {
		const pages = turns(11, 18, { error: 14 });
		const folded = ids(11, 12, 13, 14, 15, 16, 17, 18);
		const blocked = foldBlockers(pages, ids(18), false, false);
		const view = visibleTurnRows(pages, folded, blocked);
		const rail = groupedBookmarks(pages, view.rows, 10);
		expect(rail.slice(10).map((item) => turnRangeLabel(item.first, item.last))).toEqual(["11–13", "14", "15–17", "18"]);
		expect(expandRow(pages, folded, view.rows[0])).toEqual(ids(14, 15, 16, 17, 18));
	});

	test("two folded comparison endpoints expand as whole groups even after loading history", () => {
		const pages = turns(11, 18, { fragment: true });
		const folded = ids(11, 12, 16, 17, 18);
		const view = visibleTurnRows(pages, folded, none);
		for (const [from, to] of [[11, 16], [16, 11], [12, 17]]) {
			const preview = resolveSelection({ source: "rail", from, to }, view, 10);
			expect(describeFold(preview)).toBe("松开收起第 13–15 轮，保留 11–12 和 16–18");
			expect([11, 13, 15, 16].map((n) => foldMark(preview, n))).toEqual(["keep", "fold", "fold", "keep"]);
			const result = foldBetween(pages, folded, none, from - 10, to - 10, "rail", view);
			expect(result.next).toEqual(ids(13, 14, 15));
		}
		expect(foldBetween(pages, folded, none, 1, 3, "rail", view)).toBeNull();
	});

	test("a change inside a group splits and merges the corresponding bookmarks", () => {
		const pages = turns();
		const folded = ids(13, 14, 15, 16);
		folded.delete("prompt-15");
		const { rows, rowByPage } = visibleTurnRows(pages, folded, none);
		expect(rowByPage).toEqual([0, 1, 2, 2, 3, 4, 5, 6]);
		expect(rows.map((row) => row.folded)).toEqual([false, false, true, false, true, false, false]);
		expect(rows[2].steering).toBe(false);
		expect(rows[4].first).toEqual(rows[4].last);
		folded.add("prompt-15");
		expect(visibleTurnRows(pages, folded, none).rows).toHaveLength(5);
	});

	test("adjacent, repeated, out of window and fragment endpoints are rejected", () => {
		const pages = turns(11, 17, { fragment: true });
		for (const [a, b] of [[0, 5], [1, 2], [3, 3], [2, 1], [-1, 5], [2, 12]]) {
			expect(foldBetween(pages, ids(14), none, a, b)).toBeNull();
		}
		expect(foldBetween(pages, new Set(), none, 1, 3).next).toEqual(ids(12));
	});

	test("stable IDs survive older history and a leading partial response", () => {
		const folded = ids(13, 14, 15);
		for (const first of [12, 9, 1]) {
			const pages = turns(first, 18, { fragment: true });
			const view = visibleTurnRows(pages, new Set(["orphan", ...folded]), none);
			const row = view.rows.find((value) => value.folded);
			expect(pages[row.first].id).toBe("prompt-13");
			expect(pages[row.last].id).toBe("prompt-15");
			expect(view.rows[0].folded).toBe(false);
			expect(turnBookmarks(pages)[0].id).toBe("prompt-" + first);
			const rail = groupedBookmarks(pages, view.rows, first - 1);
			expect(rail.filter((item) => !item.page)).toHaveLength(first - 1);
			expect(rail[12]).toMatchObject({ first: 13, last: 15, folded: true });
			expect(rail[13].page.id).toBe("prompt-16");
			expect(view.hidden).toEqual(folded);
		}
	});

	test("running, errored and incomplete replies split a range, ordinary failing test text does not", () => {
		const pages = turns(11, 18, { error: 14, waiting: 17 });
		const blocked = foldBlockers(pages, ids(12), true, false);
		const result = foldBetween(pages, ids(12, 14), blocked, 0, 7);
		expect(result.skipped).toEqual(["正在生成", "回复出错", "暂无回复"]);
		expect(result.next).toEqual(ids(13, 15, 16));
		expect(blocked.get("prompt-18")).toBe("正在生成");
		expect(visibleTurnRows(pages, result.next, blocked).rows.filter((row) => row.folded)).toHaveLength(2);
	});

	test("a resumed reply or unanswered interaction overrides a stored fold immediately", () => {
		const pages = turns();
		for (const [streaming, waiting] of [[true, false], [false, true]]) {
			const blocked = foldBlockers(pages, new Set(), streaming, waiting);
			const view = visibleTurnRows(pages, ids(17, 18), blocked);
			expect(view.hidden).toEqual(ids(17));
			expect(view.rows.at(-1).folded).toBe(false);
		}
	});

	test("anchor keeps a clicked row below the reading line even near the end", () => {
		const anchor = { turnTop: 1000, offset: -140, aligned: true, fromEnd: 0 };
		expect(turnScrollTarget(1100, 500, anchor)).toEqual({ top: 860, space: 260 });
		expect(turnScrollTarget(2000, 500, anchor)).toEqual({ top: 860, space: 0 });
	});

	test("tab storage is per conversation, ignores damaged data and tolerates storage denial", () => {
		const previous = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
		const entries = new Map();
		try {
			Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: {
				getItem: (key) => entries.get(key), setItem: (key, value) => entries.set(key, value),
				removeItem: (key) => entries.delete(key),
			} });
			saveFolds("a", ids(13, 14));
			saveFolds("b", ids(15));
			expect(readFolds("a")).toEqual(ids(13, 14));
			expect(readFolds("b")).toEqual(ids(15));
			saveFolds("a", new Set());
			expect(entries.size).toBe(1);
			entries.set("herd.folded.b", "invalid");
			expect(readFolds("b").size).toBe(0);
			Object.defineProperty(globalThis, "sessionStorage", { configurable: true, get() { throw new Error("denied"); } });
			expect(readFolds("a").size).toBe(0);
			expect(() => saveFolds("a", ids(16))).not.toThrow();
		} finally {
			if (previous) Object.defineProperty(globalThis, "sessionStorage", previous);
			else delete globalThis.sessionStorage;
		}
	});
});
