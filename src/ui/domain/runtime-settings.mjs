export const fields = {
	herdchestra: ["herdchestra", "enabled"],
	model: ["modelRoles", "default"],
	thinking: ["defaultThinkingLevel"],
	compaction: ["compaction", "enabled"],
	retry: ["retry", "enabled"],
	retries: ["retry", "maxRetries"],
};
const types = { herdchestra: "boolean", model: "string", thinking: "string", compaction: "boolean", retry: "boolean", retries: "number" };
const levels = ["auto", "minimal", "low", "medium", "high", "xhigh", "max"];

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function valuesOf(config, legacy = false) {
	const values = {};
	for (const [key, path] of Object.entries(fields)) {
		if (path.length > 1 && config[path[0]] != null && !record(config[path[0]])) throw new Error("invalid_config");
		const value = path.reduce((obj, name) => obj?.[name], config);
		if (value != null && typeof value !== types[key]) {
			throw new Error("invalid_config");
		}
		values[key] = value ?? null;
	}
	const strategy = config.herdchestra?.newSessionModel;
	if (!legacy && (strategy === "last" || strategy === "omp")) values.model = strategy;
	return values;
}

function validChange(key, value, models, legacy) {
	if (value === null) return !legacy || key !== "herdchestra";
	if (key === "model" && !legacy && (value === "last" || value === "omp")) return true;
	if (key === "model") return typeof value === "string" && models.some(m => m.provider && m.id && m.provider + "/" + m.id === value);
	if (key === "thinking") return levels.includes(value);
	if (key === "retries") return Number.isInteger(value) && value >= 1 && value <= 20;
	return typeof value === "boolean";
}

export function validPatch(patch, models, legacy) {
	return record(patch) && Object.keys(patch).length > 0 && Object.entries(patch).every(([key, value]) =>
		Object.hasOwn(fields, key) && validChange(key, value, models, legacy));
}

// Persistent defaults in OMP 18.16 / 19.7.1. The model depends on discovery.
// CLI overlays and temporary session overrides are outside these two files.
const builtin = { herdchestra: true, model: "last", thinking: "high", compaction: true, retry: true, retries: 10 };

export function resolveSettings(values, scope, global) {
	const inherited = {};
	const effective = {};
	const sources = {};
	for (const key of Object.keys(fields)) {
		inherited[key] = global?.[key] ?? builtin[key];
		effective[key] = values[key] ?? inherited[key];
		sources[key] = values[key] !== null ? scope : global?.[key] != null ? "global" : "builtin";
	}
	return { inherited, effective, sources };
}

// A Web-only strategy overlays the native role, which remains the fallback for
// native launches and for an empty or unavailable last-used model.
export const configPaths = { ...fields, modelStrategy: ["herdchestra", "newSessionModel"] };

export function configPatch(config, patch) {
	if (!Object.hasOwn(patch, "model")) return patch;
	const { model, ...result } = patch;
	if (model === "last" || model === "omp") {
		result.modelStrategy = model;
	} else {
		if (config.herdchestra?.newSessionModel != null) result.modelStrategy = null;
		if (model !== null || config.modelRoles?.default != null) result.model = model;
	}
	return result;
}
