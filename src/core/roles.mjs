// Single table-driven source of truth for execution roles.
// Pure synchronous constants and total lookup helpers (zero I/O).

const ROLE_SPECS = Object.freeze({
	scout: Object.freeze({
		role: "scout",
		label: "Scout",
		mode: "INVESTIGATE",
		scopePrefix: "scout",
		readOnly: true,
	}),
	qa: Object.freeze({
		role: "qa",
		label: "QA",
		mode: "QA",
		scopePrefix: "qa",
		readOnly: false,
	}),
	devops: Object.freeze({
		role: "devops",
		label: "DevOps",
		mode: "DEVOPS",
		scopePrefix: "devops",
		readOnly: false,
	}),
	side: Object.freeze({
		role: "side",
		label: "Side",
		mode: "SIDE",
		scopePrefix: "side",
		readOnly: false,
	}),
	error: Object.freeze({
		role: "error",
		label: "ERROR",
		mode: "ERROR",
		scopePrefix: "error",
		readOnly: false,
		taskDispatch: false,
	}),
});

export const ALL_ROLES = Object.freeze(Object.keys(ROLE_SPECS));
export const ROLES = Object.freeze(ALL_ROLES.filter((role) => ROLE_SPECS[role].taskDispatch !== false));

export function normalizeRole(value, fallback = "qa") {
	if (typeof value === "string") {
		const key = value.trim().toLowerCase();
		if (Object.hasOwn(ROLE_SPECS, key)) return key;
	}
	return Object.hasOwn(ROLE_SPECS, fallback) ? fallback : "qa";
}

// Best-effort fallback only when no explicit role is stored; flat slugs may omit role prefixes.
export function inferRoleFromScopeId(scopeId, fallback = "qa") {
	if (typeof scopeId === "string") {
		const lower = scopeId.trim().toLowerCase();
		for (const role of ALL_ROLES) {
			if (lower.startsWith(`${ROLE_SPECS[role].scopePrefix}-`)) return role;
		}
	}
	return normalizeRole(fallback);
}
