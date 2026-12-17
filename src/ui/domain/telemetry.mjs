// Pure synchronous state and projection for Prefix-Cache radar and
// multi-model cost ledger telemetry.
// Zero I/O, zero async/await, zero host imports.

export const MAX_PREFIX_EVENTS = 32;

function asNonNegativeNumber(value, fallback = 0) {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function asNullableInteger(value) {
	return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function asNullableString(value) {
	return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function normalizeFirstDifference(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const index = asNullableInteger(raw.index);
	if (index === null) return null;
	return {
		index,
		before: asNullableString(raw.before),
		after: asNullableString(raw.after),
	};
}

const LEDGER_ROLES = Object.freeze({ root: true, scout: true, steward: true, qa: true, devops: true, side: true });

function normalizeLedgerRow(raw) {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const role = typeof raw.role === "string" && Object.hasOwn(LEDGER_ROLES, raw.role) ? raw.role : "root";
	const provider = asNullableString(raw.provider) ?? "unknown";
	const modelId = asNullableString(raw.modelId) ?? "unknown";
	const key = asNullableString(raw.key) ?? `${role}:${provider}/${modelId}`;
	return {
		key,
		role,
		provider,
		modelId,
		input: asNonNegativeNumber(raw.input),
		cacheRead: asNonNegativeNumber(raw.cacheRead),
		cacheWrite: asNonNegativeNumber(raw.cacheWrite),
		output: asNonNegativeNumber(raw.output),
		cost: asNonNegativeNumber(raw.cost),
		cacheRate: Math.min(1, asNonNegativeNumber(raw.cacheRate)),
		requests: Math.floor(asNonNegativeNumber(raw.requests)),
	};
}

function emptyTotal() {
	return {
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		cost: 0,
		cacheRate: 0,
		requests: 0,
	};
}

export function createTelemetryState() {
	return {
		prefix: {
			latest: null,
			history: [],
			breakCount: 0,
			preservedCount: 0,
		},
		ledger: {
			updatedAt: null,
			total: emptyTotal(),
			buckets: [],
		},
	};
}

export function applyPrefixTelemetry(current, raw) {
	const state = current ?? createTelemetryState();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;
	const classification = asNullableString(raw.classification);
	if (!classification) return state;

	const entry = {
		scopeId: asNullableString(raw.scopeId) ?? "main",
		role: asNullableString(raw.role) ?? "steward",
		provider: asNullableString(raw.provider),
		modelId: asNullableString(raw.modelId),
		sequence: asNullableInteger(raw.sequence) ?? state.prefix.history.length + 1,
		classification,
		format: asNullableString(raw.format),
		reason: asNullableString(raw.reason),
		messageCount: asNullableInteger(raw.messageCount),
		changedFields: Array.isArray(raw.changedFields)
			? raw.changedFields.filter((item) => typeof item === "string" && item.trim() !== "")
			: [],
		commonMessages: asNullableInteger(raw.commonMessages),
		beforeMessages: asNullableInteger(raw.beforeMessages),
		firstDifference: normalizeFirstDifference(raw.firstDifference),
		timestamp:
			typeof raw.timestamp === "number" && Number.isFinite(raw.timestamp)
				? Math.floor(raw.timestamp)
				: 0,
	};

	const history = [...state.prefix.history, entry].slice(-MAX_PREFIX_EVENTS);
	const breakCount =
		state.prefix.breakCount + (classification === "prefix-changed" ? 1 : 0);
	const preservedCount =
		state.prefix.preservedCount + (classification === "prefix-preserved" ? 1 : 0);

	return {
		...state,
		prefix: {
			latest: entry,
			history,
			breakCount,
			preservedCount,
		},
	};
}

export function applyLedgerTelemetry(current, raw) {
	const state = current ?? createTelemetryState();
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return state;

	const rawTotal = raw.total && typeof raw.total === "object" ? raw.total : null;
	const total = rawTotal
		? {
				input: asNonNegativeNumber(rawTotal.input),
				cacheRead: asNonNegativeNumber(rawTotal.cacheRead),
				cacheWrite: asNonNegativeNumber(rawTotal.cacheWrite),
				output: asNonNegativeNumber(rawTotal.output),
				cost: asNonNegativeNumber(rawTotal.cost),
				cacheRate: Math.min(1, asNonNegativeNumber(rawTotal.cacheRate)),
				requests: Math.floor(asNonNegativeNumber(rawTotal.requests)),
			}
		: emptyTotal();

	const buckets = Array.isArray(raw.buckets)
		? raw.buckets.map(normalizeLedgerRow).filter(Boolean)
		: [];

	buckets.sort((left, right) => {
		const leftRoot = left.role === "root";
		const rightRoot = right.role === "root";
		if (leftRoot !== rightRoot) return leftRoot ? -1 : 1;
		if (right.cost !== left.cost) return right.cost - left.cost;
		return left.key.localeCompare(right.key);
	});

	const updatedAt =
		typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
			? Math.floor(raw.updatedAt)
			: null;

	return {
		...state,
		ledger: {
			updatedAt,
			total,
			buckets,
		},
	};
}

function clonePrefixEntry(entry) {
	if (!entry) return null;
	return {
		...entry,
		changedFields: [...entry.changedFields],
		firstDifference: entry.firstDifference ? { ...entry.firstDifference } : null,
	};
}

export function snapshotTelemetry(state) {
	const source = state ?? createTelemetryState();
	return {
		prefix: {
			latest: clonePrefixEntry(source.prefix.latest),
			history: source.prefix.history.map(clonePrefixEntry),
			breakCount: source.prefix.breakCount,
			preservedCount: source.prefix.preservedCount,
		},
		ledger: {
			updatedAt: source.ledger.updatedAt,
			total: { ...source.ledger.total },
			buckets: source.ledger.buckets.map((bucket) => ({ ...bucket })),
		},
	};
}
