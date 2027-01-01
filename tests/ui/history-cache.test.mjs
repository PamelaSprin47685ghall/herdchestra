import { describe, expect, test } from "bun:test";
import { createUiBridgeStation } from "../../src/ui/station/bridge-station.mjs";
import { WeightedCache } from "../../web/src/lib/weighted-cache";
import { MarkdownCache } from "../../web/src/lib/markdown-cache";
import { boundMessages } from "../../web/src/lib/message-budget";
import { compareTurns, historyEdge, RecentHistory, readWindow } from "../../web/src/lib/history-window";
import { foldBetween, foldBlockers, groupedBookmarks, visibleTurnRows } from "../../web/src/lib/turn-folding";
import { createInitialWebState, reduceWebState } from "../../web/src/protocol/store";
import { locateMessage } from "../../web/src/lib/conversation-search";

import { readDirectoryTitles } from "../../web/src/lib/turn-directory";

const signal = new AbortController().signal;
const row = (id, role, content) => ({ id, type: "message", message: { role, content } });
function setup() {
	const entries = Array.from({ length: 500 }, (_, i) => [
		row("q" + i, "user", "问题 " + i),
		row("a" + i, "assistant", i === 140 ? "巨大正文".repeat(40000) : "回答 " + i),
	]).flat();
	entries.splice(60, 0, row("skill", "user", "隐藏"), row("t", "toolResult", "工具结果"));
	entries[60].message.herdSkill = true;
	entries.unshift(row("intro", "assistant", "开场白"));
	const station = createUiBridgeStation({ capabilities: { dispatch() {} } });
	station.onSessionHydrate({ id: "demo" }, entries);
	const requests = [];
	const request = async (before, options) => {
		const page = station.historyPage({ before, ...options });
		requests.push([before, options.windowMode, page.messages?.length]);
		return page;
	};
	return { station, requests, request };
}

describe("bounded history and bookmark navigation", () => {
	test("bookmarks and search share four recent windows, hits promote and the fifth evicts the coldest", async () => {
		const { request, requests, station } = setup();
		expect(station.snapshot(80).history.earlierTurns).toBe(460);
		const cache = new RecentHistory();
		const open = (anchor) => cache.open(request, anchor, signal);
		const first = await open(3);
		expect(first.messages.some((m) => m.id === "q2")).toBe(true);
		for (const n of [90, 241, 400]) await open(n);
		expect(await open("a2")).toBe(first);
		expect(await open(4)).toBe(first);
		expect(requests).toHaveLength(4);
		await open(450);
		expect(await open(3)).toBe(first);
		await open(90);
		expect(requests).toHaveLength(6);
		expect(requests.every(([, mode, length]) => mode === "turn" && length <= 24)).toBe(true);
		expect(station.historyPage({ before: "501", windowMode: "turn" }).code).toBe("stale_cursor");
		expect(await new RecentHistory().open(request, 3, signal)).not.toBe(first);
	});

	test("folding remote endpoints reuses both bodies and never loads the large gap", async () => {
		const { request, requests, station } = setup();
		const cache = new RecentHistory();
		await cache.open(request, 3, signal);
		await cache.open(request, 480, signal);
		const compare = await compareTurns(request, cache, 3, 480, 500, signal, []);
		expect(requests.slice(2).map(([, mode]) => mode)).toEqual(["outline", "outline", "outline"]);
		const pages = compare.comparison;
		expect(pages[0].id).toBe("q2");
		expect(pages.at(-1).id).toBe("q479");
		expect(pages[141 - 3].id).toBe("q140");
		expect(JSON.stringify(pages)).not.toContain("巨大正文");
		expect(locateMessage(pages, "q140")).toBe(-1);
		const blocked = foldBlockers(pages, new Set(), false, false);
		const folded = foldBetween(pages, new Set(), blocked, 0, pages.length - 1);
		const { rows } = visibleTurnRows(pages, folded.next, blocked);
		expect(rows).toHaveLength(3);
		expect(groupedBookmarks(pages, rows, 2, 500)[3]).toMatchObject({ first: 4, last: 479, folded: true });
		expect(station.historyPage({ before: "q145", search: "巨大正文" }).hits[0].id).toBe("a140");
		expect((await cache.open(request, 141, signal)).messages.some((m) => m.id === "a140")).toBe(true);
	});

	test("near-edge motion prefetches in both directions and layout alone refills the screen", () => {
		expect(historyEdge(true, true, 600, 135, 1200, "before")).toBe("before");
		expect(historyEdge(true, true, 600, 1200, 135, "after")).toBe("after");
		expect(historyEdge(true, true, 600, 0, -200)).toBe("after");
		expect(historyEdge(true, true, 600, 0, 500)).toBe("before");
		expect(historyEdge(true, true, 600, 1200, 500)).toBeUndefined();
		expect(historyEdge(true, false, 600, 1200, -200)).toBeUndefined();
		expect(historyEdge(true, true, 0, 0, 0)).toBeUndefined();
		expect(historyEdge(true, true, 600, 0, -100, undefined, "after")).toBe("before");
		expect(historyEdge(true, false, 600, 0, -100, undefined, "before")).toBeUndefined();
		expect(historyEdge(false, true, 600, 0, -100, undefined, "after")).toBeUndefined();
	});

	test("automatic pagination preserves both ends of a sparse fold and evicts the gap as one unit", async () => {
		const { request, requests } = setup();
		const base = await compareTurns(request, new RecentHistory(), 80, 320, 500, signal, []);
		requests.length = 0;
		const after = await readWindow(request, "a319", signal, "after", base, () => "q79");
		const both = await readWindow(request, "q79", signal, "before", after, () => "q320");
		expect(requests.map(([id, mode]) => [id, mode])).toEqual([["a319", "after"], ["q79", "before"]]);
		const ids = both.comparison.map((page) => page.id);
		expect(ids.indexOf("q79") + both.earlierTurns).toBe(79);
		expect(ids.indexOf("q320") + both.earlierTurns).toBe(320);
		expect(both.comparison.filter((p) => p.outline)).toHaveLength(239);
		expect(both.messages.some((m) => m.id === "a140")).toBe(false);
		for (const direction of ["before", "after"]) {
			let view = both;
			for (let i = 0; i < 7; i++) {
				if (direction === "before" && !view.start) break;
				const edge = direction === "before" ? 0 : view.messages.length - 1;
				view = await readWindow(request, view.messages[edge].id, signal, direction, view);
				expect(view.messages.length).toBeLessThanOrEqual(120);
				if (!view.comparison) break;
			}
			expect(view.comparison).toBeUndefined();
			if (direction === "after") {
				expect(view.messages[0].id).toBe("q" + view.earlierTurns);
				const next = await readWindow(request, view.messages[0].id, signal, "before", view);
				expect(next.start).toBe(view.start - 24);
			}
		}
	});

	test("paging through 500 turns in both directions evicts the opposite edge without losing a turn", async () => {
		const { request } = setup();
		let view = await readWindow(request, "q0", signal);
		const visited = new Set();
		for (const mode of ["after", "before"]) {
			visited.clear();
			for (let step = 0; step < 70; step++) {
				expect(view.messages.length).toBeLessThanOrEqual(120);
				for (const m of view.messages) if (m.id.startsWith("q")) visited.add(m.id);
				if (mode === "after" ? !view.hasLater : !view.start) break;
				const anchor = view.messages[mode === "after" ? view.messages.length - 1 : 0].id;
				view = await readWindow(request, anchor, signal, mode, view);
			}
			expect(visited.size).toBe(500);
		}
		expect(view.earlierTurns).toBe(0);
	});

	test("successive live snapshots shed older data but keep absolute cursor and the authoritative tail", () => {
		let state = createInitialWebState();
		for (let n = 0; n <= 300; n += 20) {
			const messages = Array.from({ length: 80 }, (_, i) => ({
				id: String(n + i), role: i % 2 ? "assistant" : "user", text: "内容",
			}));
			state = reduceWebState(state, { type: "snapshot", session: { id: "test" }, messages,
				history: { hasMore: n > 0, earlierTurns: n / 2, oldestId: String(n) } });
			expect(state.messages.length).toBeLessThanOrEqual(120);
			expect(state.liveSession.history.oldestId).toBe(state.messages[0].id);
			expect(state.liveSession.history.earlierTurns).toBe(Number(state.messages[0].id) / 2);
			expect(state.messages[state.messages.length - 1].id).toBe(String(n + 79));
		}
		const heavy = Array.from({ length: 90 }, (_, i) =>
			({ id: String(i), role: "user", blocks: [{ text: "文".repeat(100000) }] }));
		expect(boundMessages(heavy, "head").rows.length).toBeLessThan(24);
		expect(boundMessages(heavy, "tail", 26).rows).toHaveLength(26);
	});
});

describe("render cache", () => {
	test("LRU enforces its size budget even when just a few items are large", () => {
		const cache = new WeightedCache(4, 10);
		cache.set("a", 1, 3);
		cache.set("b", 2, 4);
		cache.set("oversize", 0, 20);
		expect(cache.get("a")).toBe(1);
		cache.set("c", 3, 6);
		expect(cache.get("b")).toBeUndefined();
		expect(cache.get("a")).toBe(1);
		expect(cache.get("oversize")).toBeUndefined();
	});
	test("completed Markdown retains blocks, links and footnotes, with no stale hits or unbounded retention", () => {
		const text = "## 内容\n\n[链接][a] 和脚注[^1]\n\n[a]: https://example.org\n\n[^1]: 注释";
		const cache = new MarkdownCache();
		const hit = cache.read(text);
		expect(hit.blocks[0].node.type).toBe("heading");
		expect(hit.definitions.a.url).toBe("https://example.org");
		expect(hit.footnoteReferenceOrder).toHaveLength(1);
		expect(cache.read(text + "changed")).not.toBe(hit);
		expect(cache.read(text)).toBe(hit);
		expect(new MarkdownCache().read(text)).not.toBe(hit);
		for (let i = 0; i < 97; i++) cache.read("### 新段落 " + i);
		expect(cache.read(text)).not.toBe(hit);
	});
});

test("directory titles read only prompts and stop when the directory closes", async () => {
	const { request, requests } = setup();
	const controller = new AbortController();
	const titles = [];
	for await (const entry of readDirectoryTitles(request, 140, 200, controller.signal)) {
		titles.push(entry);
		if (titles.length === 2) controller.abort();
	}
	expect(titles).toEqual([{ id: "q139", title: "问题 139" }, { id: "q140", title: "问题 140" }]);
	expect(requests).toEqual([["140", "outline", undefined], ["q139", "around", 1], ["q140", "around", 1]]);
});

test("a reconnect without overlapping rows cannot stitch a gap into the transcript", () => {
	const frame = id => ({ type: "snapshot", session: { id: "one" }, messages: [{ id, role: "user", text: id }],
		history: { hasMore: true, oldestId: id, earlierTurns: Number(id) } });
	const next = reduceWebState(reduceWebState(createInitialWebState(), frame("1")), frame("50"));
	expect(Array.from(next.messages, m => m.id)).toEqual(["50"]);
	expect(next.liveSession.history.oldestId).toBe("50");
});
