// Context usage derived from what the provider actually reported.
//
// omp's `getContextUsage()` is an estimate built from the mirrored session
// snapshot. On a long session that estimate can miss the message part entirely:
// the web surface showed 8.5% while the terminal footer, which reads the real
// breakdown, showed 77% for the same conversation.
//
// The provider already reported the true size of the last request, and that
// record survives in the branch. Summing prompt (input + cacheRead +
// cacheWrite) and reply tokens and dividing by the window the host resolved for
// this model reproduces the terminal number exactly, without asking the host to
// re-estimate anything.

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** Prompt + reply tokens of one provider usage record. */
export function usageTokensOf(usage) {
	if (!usage || typeof usage !== "object") return 0;
	const total = num(usage.totalTokens);
	const prompt = num(usage.input) + num(usage.cacheRead ?? usage.cache_read) + num(usage.cacheWrite ?? usage.cache_write);
	const reply = num(usage.output);
	const summed = prompt + reply;
	// Prefer the explicit total when the provider sent one, but never trust it
	// over a larger sum: some providers count only billable output in `total`.
	return Math.max(total, summed);
}

function lastAssistantUsage(entries) {
	if (!Array.isArray(entries)) return null;
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		const message = entry?.message ?? entry;
		if (!message || message.role !== "assistant") continue;
		const usage = message.usage;
		if (usageTokensOf(usage) > 0) return usage;
	}
	return null;
}

/**
 * @param {unknown[]} entries Branch entries, oldest first.
 * @param {number} contextWindow Resolved window for the current model.
 * @returns {{ tokens: number, contextWindow?: number, percent?: number } | null}
 */
export function deriveContextUsage(entries, contextWindow) {
	const usage = lastAssistantUsage(entries);
	if (!usage) return null;
	const tokens = usageTokensOf(usage);
	const window = num(contextWindow);
	if (window <= 0) return { tokens };
	// Truncate, never round: the terminal footer reports 77% for 198813/256000.
	// Rounding would print 78% and the two surfaces would disagree again.
	return { tokens, contextWindow: window, percent: Math.floor((tokens / window) * 100) };
}
