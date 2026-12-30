import type { HighlightRequest, HighlightResult } from "./code-highlight";
import { highlightedBands } from "./code-window";
import { payloadWeight, WeightedCache } from "./weighted-cache";

const MAX_SOURCE_LENGTH = 100_000;
const CACHE_BYTES = 32 * 1024 * 1024;

// The tab dispatches one job at a time. Cache only completed, ready-to-send
// results, so a banded hit skips both tokenization and splitting the HTML.
export function createCachedHighlighter(
	render: (code: string, lang: string) => Promise<string>,
	budget = CACHE_BYTES,
) {
	const cache = new WeightedCache<string, NonNullable<HighlightResult>>(64, budget);
	return async ({ code, lang, bands }: HighlightRequest): Promise<HighlightResult> => {
		const key = code.length <= MAX_SOURCE_LENGTH ? JSON.stringify([lang, bands, code]) : undefined;
		if (key !== undefined) {
			const cached = cache.get(key);
			if (cached !== undefined) return cached;
		}

		const html = await render(code, lang);
		const result = bands ? highlightedBands(html, code) : html;
		if (key !== undefined && result !== null) {
			// Conservatively charge two bytes per UTF-16 unit, including the key.
			cache.set(key, result, key.length * 2 + payloadWeight(result));
		}
		return result;
	};
}
