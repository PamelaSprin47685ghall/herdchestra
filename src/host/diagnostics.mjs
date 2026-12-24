// Lean bounded in-memory diagnostic ring buffer for host subsystems.
// Purely synchronous, zero external dependencies, zero disk spam.

const MAX_DIAGNOSTICS = 64;
const entries = [];

export function recordDiagnostic(scope, error, context = null) {
	const message = error instanceof Error ? error.message : String(error);
	const entry = Object.freeze({
		at: Date.now(),
		scope: typeof scope === "string" && scope ? scope : "host",
		message,
		...(context && typeof context === "object" ? { context } : {}),
	});
	entries.push(entry);
	if (entries.length > MAX_DIAGNOSTICS) {
		entries.splice(0, entries.length - MAX_DIAGNOSTICS);
	}
	return entry;
}

export function recentDiagnostics(limit = MAX_DIAGNOSTICS) {
	const count = Number.isInteger(limit) && limit > 0 ? Math.min(limit, entries.length) : entries.length;
	return entries.slice(entries.length - count);
}

export function clearDiagnostics() {
	entries.length = 0;
}
