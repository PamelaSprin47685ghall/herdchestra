// Flat, path-free scope identifiers for asynchronous worker sub-sessions.
// All roles share one flat namespace with no role prefix.
// Pure total functions: any input yields a safe, unique, lowercase identifier.

const MAX_SLUG_LENGTH = 40;

function normalizeScopeName(raw) {
	if (typeof raw !== "string") return null;
	const stripped = raw
		.trim()
		.replace(/^\/+/, "")
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/^[-_]+|[-_]+$/g, "");
	if (stripped === "") return null;
	const clipped = stripped.slice(0, MAX_SLUG_LENGTH).replace(/[-_]+$/g, "");
	return clipped === "" ? null : clipped;
}

function toIdSet(existingIds) {
	if (existingIds instanceof Set) return existingIds;
	if (Array.isArray(existingIds)) return new Set(existingIds);
	if (existingIds && typeof existingIds === "object") return new Set(Object.keys(existingIds));
	return new Set();
}

export function allocateScopeId(existingIds, rawName, nextSeq = 1) {
	const taken = toIdSet(existingIds);
	const seq = Number.isInteger(nextSeq) && nextSeq > 0 ? nextSeq : 1;
	const slug = normalizeScopeName(rawName);
	const base = slug === null ? `scope-${seq}` : slug;

	if (!taken.has(base)) return base;

	let suffix = seq;
	let candidate = `${base}-${suffix}`;
	while (taken.has(candidate)) {
		suffix += 1;
		candidate = `${base}-${suffix}`;
	}
	return candidate;
}
