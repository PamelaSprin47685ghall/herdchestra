// Single table-driven source of truth for Herdchestra execution roles.
// Pure synchronous constants and total lookup helpers (zero I/O, zero upward imports).

export const ROLE_SPECS = Object.freeze({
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
});

export const ROLES = Object.freeze(Object.keys(ROLE_SPECS));

export function isValidRole(value) {
	return typeof value === "string" && Object.hasOwn(ROLE_SPECS, value);
}

export function normalizeRole(value, fallback = "qa") {
	if (typeof value === "string") {
		const key = value.trim().toLowerCase();
		if (Object.hasOwn(ROLE_SPECS, key)) return key;
	}
	return Object.hasOwn(ROLE_SPECS, fallback) ? fallback : "qa";
}

export function roleSpec(role, fallback = "qa") {
	return ROLE_SPECS[normalizeRole(role, fallback)];
}

export function inferRoleFromScopeId(scopeId, fallback = "qa") {
	if (typeof scopeId === "string") {
		const lower = scopeId.trim().toLowerCase();
		for (const role of ROLES) {
			if (lower.startsWith(`${ROLE_SPECS[role].scopePrefix}-`)) return role;
		}
	}
	return normalizeRole(fallback);
}
