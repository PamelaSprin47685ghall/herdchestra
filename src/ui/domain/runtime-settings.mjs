const extended = {
	taskModel: ["modelRoles", "task"],
	agentModels: ["task", "agentModelOverrides"],
	concurrency: ["task", "maxConcurrency"],
	parallelLimit: ["herdchestra", "previousConcurrency"],
	depth: ["task", "maxRecursionDepth"],
	runtime: ["task", "maxRuntimeMs"],
	budget: ["task", "softRequestBudget"],
	plan: ["plan", "defaultOnStartup"],
	vibe: ["herdchestra", "webStartupVibe"],
	herdVibe: ["herdchestra", "vibe"],
	review: ["herdchestra", "review"],
};
export const fields = {
	...extended,
	herdchestra: ["herdchestra", "enabled"],
	model: ["modelRoles", "default"],
	thinking: ["defaultThinkingLevel"],
	compaction: ["compaction", "enabled"],
	retry: ["retry", "enabled"],
	retries: ["retry", "maxRetries"],
};
const types = {
	taskModel: "string", agentModels: "object", concurrency: "number", parallelLimit: "number",
	depth: "number", runtime: "number", budget: "number", plan: "boolean", vibe: "boolean",
	herdVibe: "boolean", review: "string",
	herdchestra: "boolean", model: "string", thinking: "string", compaction: "boolean", retry: "boolean", retries: "number" };
const levels = ["auto", "minimal", "low", "medium", "high", "xhigh", "max"];

const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

export function valuesOf(config, legacy = false) {
	const values = {};
	for (const [key, path] of Object.entries(fields)) {
		if (legacy && Object.hasOwn(extended, key)) continue;
		if (path.length > 1 && config[path[0]] != null && !record(config[path[0]])) throw new Error("invalid_config");
		const value = path.reduce((obj, name) => obj?.[name], config);
		if (key === "agentModels" && value != null) {
			if (!record(value)) throw new Error("invalid_config");
			values[key] = Object.fromEntries(Object.entries(value).filter(([name, models]) =>
				validAgentName(name) && validModelList(models)));
			continue;
		}
		if (key === "taskModel" && Array.isArray(value) && validModelList(value)) {
			values[key] = value;
			continue;
		}
		if (value != null && typeof value !== types[key]) {
			throw new Error("invalid_config");
		}
		values[key] = value ?? null;
	}
	const strategy = config.herdchestra?.newSessionModel;
	if (!legacy && (strategy === "last" || strategy === "omp")) values.model = strategy;
	return values;
}

export function validAgentName(name) {
	return typeof name === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9_./:-]{0,127}$/.test(name) && !Object.hasOwn(Object.prototype, name) && name !== "prototype";
}
function validModelList(value) {
	return typeof value === "string" || (Array.isArray(value) && value.every(v => typeof v === "string"));
}

export function agentCatalog(discovered, disabled) {
	const excluded = new Set(Array.isArray(disabled) ? disabled : []);
	return (discovered?.agents ?? []).filter(a => validAgentName(a.name) && !excluded.has(a.name))
		.map(a => ({ name: a.name, models: validModelList(a.model) ? [a.model].flat() : [] }));
}

function validChange(key, value, models, legacy, agents, current) {
	if (legacy && Object.hasOwn(extended, key)) return false;
	if (key === "agentModels") {
		return record(value) && Object.entries(value).every(([name, model]) => validAgentName(name) &&
			(model === null ? Object.hasOwn(current?.agentModels ?? {}, name) :
				agents.some(a => a.name === name) && validChange("taskModel", model, models)));
	}
	if (value === null) return !legacy || key !== "herdchestra";
	if (key === "model" && !legacy && (value === "last" || value === "omp")) return true;
	if (key === "review") return ["off", "on", "plus", "plusplus"].includes(value);
	if (types[key] === "number" && key !== "retries") {
		return Number.isSafeInteger(value) && value >= 0 && value <= 2147483647 &&
			(key !== "parallelLimit" || value !== 1);
	}
	if (key === "model" || key === "taskModel") return typeof value === "string" && models.some(m => m.provider && m.id && m.provider + "/" + m.id === value);
	if (key === "thinking") return levels.includes(value);
	if (key === "retries") return Number.isInteger(value) && value >= 1 && value <= 20;
	return typeof value === "boolean";
}

export function validPatch(patch, models, legacy, agents = [], current) {
	return record(patch) && !(patch.plan && patch.vibe) && Object.keys(patch).length > 0 && Object.entries(patch).every(([key, value]) =>
		Object.hasOwn(fields, key) && validChange(key, value, models, legacy, agents, current));
}

// Persistent defaults in OMP 18.16 / 19.7.1. The model depends on discovery.
// CLI overlays and temporary session overrides are outside these two files.
const builtin = {
	taskModel: null, agentModels: {}, concurrency: 32, parallelLimit: 32, depth: 1, runtime: 0, budget: 200,
	plan: false, vibe: false, herdVibe: false, review: "off",
	herdchestra: true, model: "last", thinking: "high", compaction: true, retry: true, retries: 10 };

export function resolveSettings(values, scope, global) {
	const inherited = {};
	const effective = {};
	const sources = {};
	for (const key of Object.keys(values)) {
		inherited[key] = global?.[key] ?? builtin[key];
		effective[key] = values[key] ?? inherited[key];
		sources[key] = values[key] !== null ? scope : global?.[key] != null ? "global" : "builtin";
	}
	if ("agentModels" in values) effective.agentModels = { ...inherited.agentModels, ...values.agentModels };
	return { inherited, effective, sources };
}

// A Web-only strategy overlays the native role, which remains the fallback for
// native launches and for an empty or unavailable last-used model.
export const configPaths = { ...fields, modelStrategy: ["herdchestra", "newSessionModel"] };

export function configPatch(config, patch) {
	if (patch.agentModels) {
		const overrides = { ...config.task?.agentModelOverrides };
		for (const [name, model] of Object.entries(patch.agentModels)) {
			if (model === null) delete overrides[name];
			else overrides[name] = model;
		}
		patch = { ...patch, agentModels: Object.keys(overrides).length ? overrides : null };
	}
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
