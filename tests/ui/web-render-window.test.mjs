import { describe, expect, test } from "bun:test";
import { latestWindow, turnWindow, WINDOW_THRESHOLD } from "../../web/src/lib/turn-window";
import { BAND_LINES, codeMode, highlightedBands, lineBands } from "../../web/src/lib/code-window";

describe("conversation render window", () => {
	test("a distant bookmark and the newest turn are immediately in range", () => {
		const initial = latestWindow(500);
		expect(initial.last).toBe(499);
		expect(initial.first).toBeGreaterThan(470);
		const jump = turnWindow(initial, 500, 135, 139);
		expect(jump.first).toBeLessThan(135);
		expect(jump.last).toBeGreaterThan(139);
		expect(turnWindow(jump, 500, 136, 140)).toBe(jump);
		const start = turnWindow(jump, 500, 0, 4);
		expect(start.first).toBe(0);
		expect(turnWindow(start, 500, 495, 499).last).toBe(499);
	});
	test("resizing, prepending, and folding keep the entire viewport in bounds", () => {
		let range = latestWindow(0);
		for (const [count, first, last] of [[500, 489, 499], [530, 519, 529], [495, 35, 93], [495, 43, 45]]) {
			range = turnWindow(range, count, first, last);
			expect(range.first).toBeGreaterThanOrEqual(0);
			expect(range.first).toBeLessThanOrEqual(first);
			expect(range.last).toBeGreaterThanOrEqual(last);
			expect(range.last).toBeLessThan(count);
			expect(turnWindow(range, count, first, last)).toBe(range);
		}
		const short = turnWindow(range, WINDOW_THRESHOLD, 0, 2);
		expect(turnWindow(short, WINDOW_THRESHOLD, 8, 10)).toBe(short);
	});
});

describe("code render window", () => {
	test("moderate code gets bands, pathological inputs retain their raw source", () => {
		expect(codeMode("const n = 42")).toBe("full");
		expect(codeMode("x\n".repeat(400))).toBe("bands");
		expect(codeMode(("x".repeat(512) + "\n").repeat(66))).toBe("bands");
		expect(codeMode("x".repeat(20000))).toBe("plain");
		expect(codeMode("x\n".repeat(140000))).toBe("plain");
	});
	test("bands preserve blank lines, trailing newlines, and the exact source between raw and highlighted runs", () => {
		for (const text of ["中🙂\n".repeat(BAND_LINES), "\n".repeat(BAND_LINES + 1), "a\n".repeat(403) + "end"]) {
			const raw = lineBands(text);
			expect(raw.join("")).toBe(text);
			const html = text.split("\n").map(line => '<span class="line"><span>' + line + '</span></span>').join("\n");
			const bands = highlightedBands('<pre class="shiki"><code>' + html + '</code></pre>', text);
			expect(bands.map(band => band.replace(/<[^>]+>/g, ""))).toEqual(raw);
		}
		expect(highlightedBands("<pre>no code</pre>", "a")).toBeNull();
		expect(highlightedBands("<pre><code>changed format</code></pre>", "a")).toBeNull();
	});
});
