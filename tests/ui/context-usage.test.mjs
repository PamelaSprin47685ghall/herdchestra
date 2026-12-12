import { describe, expect, test } from "bun:test";
import { deriveContextUsage, usageTokensOf } from "../../src/ui/domain/context-usage.mjs";

const assistant = (usage) => ({ type: "message", message: { role: "assistant", usage } });

describe("ui/domain context usage", () => {
	test("reproduces the terminal footer for a cached long session", () => {
		// Numbers taken from a real transcript: the last request carried a 197437
		// token cached prefix plus 1286 fresh prompt tokens and a 90 token reply.
		// 198813 / 256000 is 77.66%, which the terminal prints as 77%.
		const entries = [assistant({ input: 1286, output: 90, cacheRead: 197437, cacheWrite: 0, totalTokens: 198813 })];
		const usage = deriveContextUsage(entries, 256000);
		expect(usage?.tokens).toBe(198813);
		expect(usage?.contextWindow).toBe(256000);
		expect(usage?.percent).toBe(77);
	});

	test("truncates instead of rounding so both surfaces agree", () => {
		const entries = [assistant({ input: 199_000, output: 0, cacheRead: 0, cacheWrite: 0 })];
		// 199000 / 256000 = 77.73%. Rounding would print 78 and disagree with omp.
		expect(deriveContextUsage(entries, 256000)?.percent).toBe(77);
	});

	test("takes the newest assistant record and ignores other roles", () => {
		const entries = [
			assistant({ input: 1000, output: 10 }),
			{ type: "message", message: { role: "user", usage: { input: 999_999 } } },
			{ type: "message", message: { role: "assistant" } },
			assistant({ input: 2000, output: 20 }),
		];
		expect(deriveContextUsage(entries, 256000)?.tokens).toBe(2020);
	});

	test("keeps the token count when the window is unknown", () => {
		const usage = deriveContextUsage([assistant({ input: 500, output: 5 })], 0);
		expect(usage).toEqual({ tokens: 505 });
	});

	test("returns null when no assistant record carries usage", () => {
		expect(deriveContextUsage([{ type: "message", message: { role: "user" } }], 256000)).toBeNull();
		expect(deriveContextUsage(null, 256000)).toBeNull();
	});

	test("never trusts an explicit total over a larger component sum", () => {
		expect(usageTokensOf({ input: 10, cacheRead: 90, cacheWrite: 0, output: 5, totalTokens: 20 })).toBe(105);
		expect(usageTokensOf({ input: 10, output: 5, totalTokens: 15 })).toBe(15);
		expect(usageTokensOf(null)).toBe(0);
	});
});
