import { describe, expect, test } from "bun:test";
import { createCachedHighlighter } from "../../web/src/lib/highlight-cache";

const request = (code, lang = "js", bands = false) => ({ id: 1, code, lang, bands });

describe("highlight worker cache", () => {
	test("charges the key and output, refreshes recency and bypasses an oversize result", async () => {
		const calls = [];
		const entryBytes = 2 * (JSON.stringify(["js", false, "a"]).length + 10);
		const highlight = createCachedHighlighter(async code => {
			calls.push(code);
			return code.repeat(code === "x" ? 100 : 10);
		}, 2 * entryBytes);
		for (const code of "abacxaab") expect(await highlight(request(code))).toStartWith(code);
		expect(calls).toEqual(["a", "b", "c", "x", "b"]);
		await highlight(request("x"));
		expect(calls.at(-1)).toBe("x");
	});

	test("retains at most 64 results and skips sources over 100,000 characters", async () => {
		let calls = 0;
		const highlight = createCachedHighlighter(async () => String(++calls));
		for (let i = 0; i < 65; i++) await highlight(request(String(i)));
		expect(await highlight(request("1"))).toBe("2");
		expect(await highlight(request("0"))).toBe("66");
		const large = request("a".repeat(100_001));
		expect(await highlight(large)).not.toBe(await highlight(large));
		expect(await highlight(request("1"))).toBe("2");
	});

	test("reuses final bands across job IDs and distinguishes languages and output modes", async () => {
		let calls = 0;
		const highlight = createCachedHighlighter(async () => {
			calls++;
			return '<pre><code><span class="line">x</span></code></pre>';
		});
		const job = request("x", "js", true);
		const result = await highlight(job);
		expect(result).toEqual(['<span class="line">x</span>']);
		expect(await highlight({ ...job, id: 2 })).toBe(result);
		expect(await highlight(request("x"))).toStartWith("<pre>");
		await highlight(request("x", "ts", true));
		expect(calls).toBe(3);
	});

	test("failed renders and malformed bands are retried", async () => {
		let calls = 0;
		const highlight = createCachedHighlighter(async () => {
			if (++calls === 1) throw new Error("grammar");
			return calls === 2 ? "invalid" : '<code><span class="line">x</span></code>';
		});
		const job = request("x", "js", true);
		await expect(highlight(job)).rejects.toThrow("grammar");
		expect(await highlight(job)).toBeNull();
		expect(await highlight(job)).toEqual(['<span class="line">x</span>']);
	});
});
