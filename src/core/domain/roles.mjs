// Single table-driven source of truth for Herdchestra execution roles.
// Pure synchronous constants and total lookup helpers (zero I/O, zero upward imports).

export const ROLE_SPECS = Object.freeze({
	steward: Object.freeze({
		role: "steward",
		label: "Steward",
		feature: "stewardModel",
		cliName: "model.steward",
		legacyCliName: "steward-model",
		envKeys: Object.freeze(["HERD_MODEL_STEWARD", "HERD_STEWARD_MODEL"]),
		syncPhase: "investigate",
		mode: "INVESTIGATE",
		scopePrefix: "steward",
		readOnly: true,
	}),
	qa: Object.freeze({
		role: "qa",
		label: "QA",
		feature: "qaModel",
		cliName: "model.qa",
		legacyCliName: "qa-model",
		envKeys: Object.freeze(["HERD_MODEL_QA", "HERD_QA_MODEL"]),
		syncPhase: "verify",
		mode: "QA",
		scopePrefix: "qa",
		readOnly: false,
	}),
	devops: Object.freeze({
		role: "devops",
		label: "DevOps",
		feature: "devopsModel",
		cliName: "model.devops",
		legacyCliName: "devops-model",
		envKeys: Object.freeze(["HERD_MODEL_DEVOPS", "HERD_DEVOPS_MODEL"]),
		syncPhase: "develop",
		mode: "DEVOPS",
		scopePrefix: "devops",
		readOnly: false,
	}),
});

export const ROLES = Object.freeze(Object.keys(ROLE_SPECS));

export const PHASE_TO_ROLE = Object.freeze(
	Object.fromEntries(ROLES.map((role) => [ROLE_SPECS[role].syncPhase, role])),
);

export const FEATURE_TO_ROLE = Object.freeze(
	Object.fromEntries(ROLES.map((role) => [ROLE_SPECS[role].feature, role])),
);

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
