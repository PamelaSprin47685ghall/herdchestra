// Bounded 64-entry diagnostics ring buffer with consecutive deduplication.

const DEFAULT_LIMIT = 64;

export function createDiagnostics(limit = DEFAULT_LIMIT) {
	const size = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_LIMIT;
	const slots = new Array(size);
	let cursor = 0;
	let totalCount = 0;

	function record(domain, error, detail) {
		const message = error instanceof Error ? error.message : String(error ?? "");
		const newest = totalCount > 0 ? slots[(cursor - 1 + size) % size] : undefined;
		if (newest && newest.domain === domain && newest.message === message) {
			newest.count += 1;
			newest.t = Date.now();
			if (detail !== undefined) newest.detail = detail;
			return newest;
		}
		const entry = { t: Date.now(), domain, message, count: 1 };
		if (detail !== undefined) entry.detail = detail;
		slots[cursor] = entry;
		cursor = (cursor + 1) % size;
		totalCount += 1;
		return entry;
	}

	function snapshot() {
		const count = Math.min(totalCount, size);
		const out = new Array(count);
		for (let step = count; step > 0; step -= 1) {
			out[count - step] = slots[(cursor - step + size) % size];
		}
		return out;
	}

	function reset() {
		slots.fill(undefined);
		cursor = 0;
		totalCount = 0;
	}

	return {
		limit: size,
		record,
		snapshot,
		reset,
		total: () => totalCount,
	};
}

const shared = createDiagnostics();

export const record = shared.record;
export const snapshot = shared.snapshot;
export const reset = shared.reset;
export const total = shared.total;

export function formatDiagnostics(entries, reports = []) {
	const formatDetail = (value) => {
		if (value === undefined) return "";
		try {
			return ` ${JSON.stringify(value)}`;
		} catch {
			return ` ${String(value)}`;
		}
	};
	const lines = (Array.isArray(entries) ? entries : []).map((entry) => {
		const repeat = entry.count > 1 ? ` ×${entry.count}` : "";
		return `${new Date(entry.t).toISOString()} [${entry.domain}] ${entry.message}${repeat}${formatDetail(entry.detail)}`;
	});
	for (const report of Array.isArray(reports) ? reports : []) {
		lines.push(`[provider latest]${formatDetail(report)}`);
	}
	return lines.join("\n");
}
