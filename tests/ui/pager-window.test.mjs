// 页码压缩：长会话不靠横向滚动找当前页，中间断开处给省略号，首尾固定。
// Implements: web/src/lib/pager-window.ts (buildPagerItems)
import { describe, expect, test } from "bun:test";
import { buildPagerItems } from "../../web/src/lib/pager-window";

function pagesOf(items) {
	return items.filter((item) => item.kind === "page").map((item) => item.index);
}

function shapeOf(items) {
	return items.map((item) => (item.kind === "gap" ? "…" : item.index));
}

describe("buildPagerItems: 页数不多时原样显示", () => {
	test("0 页什么都不渲染", () => {
		expect(buildPagerItems(0, 0)).toEqual([]);
	});

	test("2 页就是 1-2，和截图里的短会话一致", () => {
		expect(shapeOf(buildPagerItems(2, 1))).toEqual([0, 1]);
	});

	test("恰好 9 页仍然全部显示，不插省略号", () => {
		const items = buildPagerItems(9, 4);
		expect(shapeOf(items)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
		expect(items.every((item) => item.kind === "page")).toBe(true);
	});

	test("10 页开始压缩", () => {
		expect(shapeOf(buildPagerItems(10, 5))).toEqual([0, "…", 3, 4, 5, 6, 7, "…", 9]);
	});
});

describe("buildPagerItems: 长会话压缩", () => {
	test("中间某页：首尾 + 左右各 2 页", () => {
		expect(shapeOf(buildPagerItems(48, 23))).toEqual([0, "…", 21, 22, 23, 24, 25, "…", 47]);
	});

	test("第一页：不压缩左侧，窗口从 1 开始", () => {
		expect(shapeOf(buildPagerItems(48, 0))).toEqual([0, 1, 2, "…", 47]);
	});

	test("最后一页：右侧不留省略号", () => {
		expect(shapeOf(buildPagerItems(48, 47))).toEqual([0, "…", 45, 46, 47]);
	});

	test("贴边但不越界时省略号自动消失", () => {
		expect(shapeOf(buildPagerItems(48, 1))).toEqual([0, 1, 2, 3, "…", 47]);
		expect(shapeOf(buildPagerItems(48, 46))).toEqual([0, "…", 44, 45, 46, 47]);
	});

	test("当前页始终可见、页码严格递增且不重复", () => {
		for (let total = 10; total <= 120; total += 7) {
			for (let active = 0; active < total; active += 1) {
				const items = buildPagerItems(total, active);
				const pages = pagesOf(items);
				expect(pages).toContain(active);
				expect(pages).toContain(0);
				expect(pages).toContain(total - 1);
				expect(new Set(pages).size).toBe(pages.length);
				expect([...pages].sort((a, b) => a - b)).toEqual(pages);
				// 压缩后格子数有上界，轨道不再依赖横向滚动
				expect(items.length).toBeLessThanOrEqual(9);
			}
		}
	});

	test("省略号 id 唯一，相邻页之间不会两个都插", () => {
		for (let active = 0; active < 60; active += 1) {
			const items = buildPagerItems(60, active);
			const gaps = items.filter((item) => item.kind === "gap");
			expect(new Set(gaps.map((gap) => gap.id)).size).toBe(gaps.length);
			expect(gaps.length).toBeLessThanOrEqual(2);
			for (let i = 1; i < items.length; i += 1) {
				expect(items[i].kind === "gap" && items[i - 1].kind === "gap").toBe(false);
			}
		}
	});
});

describe("buildPagerItems: 越界与自定义窗口", () => {
	test("activeIndex 越界时夹回合法范围", () => {
		expect(pagesOf(buildPagerItems(20, -5))).toContain(0);
		expect(pagesOf(buildPagerItems(20, 999))).toContain(19);
	});

	test("radius 变大时窗口跟着变宽", () => {
		expect(shapeOf(buildPagerItems(48, 23, { radius: 3 }))).toEqual([
			0,
			"…",
			20,
			21,
			22,
			23,
			24,
			25,
			26,
			"…",
			47,
		]);
	});

	test("maxPages 调大后直接不压缩", () => {
		const items = buildPagerItems(12, 5, { maxPages: 20 });
		expect(items.length).toBe(12);
		expect(items.every((item) => item.kind === "page")).toBe(true);
	});
});
