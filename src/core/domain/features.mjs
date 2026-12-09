// /herd feature switches:
// - `chinese`: on | off (default on)
// - `qaModel` (CLI alias `qa-model`): inherit | smol[:thinking] | [provider/]model[:thinking]

const VALID_THINKING_LEVELS = new Set([
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"auto",
]);

function freezeFeature(definition) {
	return Object.freeze({
		...definition,
		...(Array.isArray(definition.states)
			? { states: Object.freeze(definition.states.slice()) }
			: {}),
	});
}

export function parseQaModelSpec(raw) {
	if (typeof raw !== "string") {
		return { ok: false, code: "INVALID_QA_MODEL", message: "qa-model must be a non-empty string." };
	}
	const trimmed = raw.trim();
	if (trimmed === "" || /\s/.test(trimmed)) {
		return {
			ok: false,
			code: "INVALID_QA_MODEL",
			message: `Invalid qa-model "${raw}". Expected inherit, smol[:thinking], or [provider/]model[:thinking].`,
		};
	}

	let target = trimmed;
	let thinking = null;
	const colon = trimmed.lastIndexOf(":");
	if (colon >= 0) {
		const suffix = trimmed.slice(colon + 1);
		const prefix = trimmed.slice(0, colon);
		if (prefix === "" || !VALID_THINKING_LEVELS.has(suffix.toLowerCase())) {
			return {
				ok: false,
				code: "INVALID_QA_MODEL",
				message: `Invalid thinking level in qa-model "${trimmed}". Valid levels: ${[...VALID_THINKING_LEVELS].join(", ")}.`,
			};
		}
		target = prefix;
		thinking = suffix.toLowerCase();
	}

	const lowerTarget = target.toLowerCase();
	if (lowerTarget === "inherit") {
		return Object.freeze({
			ok: true,
			kind: "inherit",
			provider: null,
			modelId: null,
			thinking,
			normalized: thinking ? `inherit:${thinking}` : "inherit",
		});
	}
	if (lowerTarget === "smol") {
		return Object.freeze({
			ok: true,
			kind: "smol",
			provider: null,
			modelId: null,
			thinking,
			normalized: thinking ? `smol:${thinking}` : "smol",
		});
	}

	const slash = target.indexOf("/");
	if (slash >= 0) {
		const provider = target.slice(0, slash);
		const modelId = target.slice(slash + 1);
		if (provider === "" || modelId === "") {
			return {
				ok: false,
				code: "INVALID_QA_MODEL",
				message: `Invalid provider/model in qa-model "${trimmed}".`,
			};
		}
		return Object.freeze({
			ok: true,
			kind: "explicit",
			provider,
			modelId,
			thinking,
			normalized: thinking ? `${provider}/${modelId}:${thinking}` : `${provider}/${modelId}`,
		});
	}

	return Object.freeze({
		ok: true,
		kind: "explicit",
		provider: null,
		modelId: target,
		thinking,
		normalized: thinking ? `${target}:${thinking}` : target,
	});
}

export const FEATURES = Object.freeze({
	chinese: freezeFeature({
		kind: "enum",
		cliName: "chinese",
		states: ["off", "on"],
		fallback: "on",
	}),
	qaModel: freezeFeature({
		kind: "model",
		cliName: "qa-model",
		states: ["inherit", "smol", "<provider/model>[:thinking]"],
		fallback: "inherit",
	}),
});

export const FEATURE_NAMES = Object.freeze(Object.keys(FEATURES));

const FEATURE_ALIASES = Object.freeze({
	chinese: "chinese",
	qamodel: "qaModel",
	"qa-model": "qaModel",
	qa_model: "qaModel",
});

function resolveFeatureName(raw) {
	if (typeof raw !== "string") return null;
	const key = raw.trim().toLowerCase();
	return Object.hasOwn(FEATURE_ALIASES, key) ? FEATURE_ALIASES[key] : null;
}

function validateFeatureValue(name, raw) {
	const definition = FEATURES[name];
	if (!definition) return { ok: false, value: null };
	if (definition.kind === "enum") {
		const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
		if (!definition.states.includes(value)) return { ok: false, value };
		return { ok: true, value };
	}
	if (definition.kind === "model") {
		const parsed = parseQaModelSpec(raw);
		return parsed.ok ? { ok: true, value: parsed.normalized } : { ok: false, value: String(raw ?? "") };
	}
	return { ok: false, value: null };
}

export function defaultFeatures() {
	const out = {};
	for (const name of FEATURE_NAMES) out[name] = FEATURES[name].fallback;
	return out;
}

export function normalizeFeatures(input) {
	const source = input !== null && typeof input === "object" ? input : {};
	const out = {};
	for (const name of FEATURE_NAMES) {
		const cliName = FEATURES[name].cliName;
		const raw = Object.hasOwn(source, name)
			? source[name]
			: Object.hasOwn(source, cliName)
				? source[cliName]
				: undefined;
		const checked = validateFeatureValue(name, raw);
		out[name] = checked.ok ? checked.value : FEATURES[name].fallback;
	}
	return out;
}

function readEnv(env, key) {
	if (!env || typeof env !== "object" || !Object.hasOwn(env, key)) return undefined;
	const value = env[key];
	if (value === undefined || value === null) return undefined;
	const text = String(value).trim();
	return text === "" ? undefined : text;
}

function invalidState(feature, wanted) {
	const definition = FEATURES[feature];
	const available = definition.states;
	return {
		ok: false,
		code: "INVALID_FEATURE_STATE",
		feature,
		wanted,
		available,
		message: `Invalid state "${wanted}" for ${definition.cliName}. Available: ${available.join(", ")}`,
	};
}

export function parseFeatureEnv(env = process.env) {
	const values = defaultFeatures();
	const explicit = {};
	for (const name of FEATURE_NAMES) {
		let wanted;
		if (name === "chinese") {
			wanted = readEnv(env, "HERD_CHINESE");
			if (wanted === undefined) {
				const disabled = readEnv(env, "HERD_DISABLE_CHINESE")?.toLowerCase();
				if (disabled === "1" || disabled === "true") wanted = "off";
			}
			if (wanted === undefined) {
				wanted = readEnv(env, "HERD_CHINESE_REMINDER");
				if (wanted === undefined) {
					const legacyDisabled = readEnv(env, "HERD_DISABLE_CHINESE_REMINDER")?.toLowerCase();
					if (legacyDisabled === "1" || legacyDisabled === "true") wanted = "off";
				}
			}
		} else if (name === "qaModel") {
			wanted = readEnv(env, "HERD_QA_MODEL");
		}
		if (wanted === undefined) continue;
		const checked = validateFeatureValue(name, wanted);
		if (!checked.ok) return invalidState(name, wanted);
		values[name] = checked.value;
		explicit[name] = checked.value;
	}
	return { ok: true, values, explicit };
}

export function mergeFeatures(persisted, explicit) {
	const out = normalizeFeatures(persisted);
	if (explicit === null || typeof explicit !== "object") return out;
	for (const name of FEATURE_NAMES) {
		const cliName = FEATURES[name].cliName;
		const raw = Object.hasOwn(explicit, name)
			? explicit[name]
			: Object.hasOwn(explicit, cliName)
				? explicit[cliName]
				: undefined;
		if (raw === undefined) continue;
		const checked = validateFeatureValue(name, raw);
		if (checked.ok) out[name] = checked.value;
	}
	return out;
}

export function parseHerdCommand(args = "", current = {}) {
	const words = (Array.isArray(args) ? args : String(args ?? "").split(/\s+/))
		.map((word) => String(word))
		.filter((word) => word !== "");
	const values = normalizeFeatures(current);
	const cliNames = FEATURE_NAMES.map((name) => FEATURES[name].cliName);
	if (words.length === 0) {
		return {
			kind: "list",
			message: FEATURE_NAMES.map((name) => `${FEATURES[name].cliName}=${values[name]}`).join(" "),
		};
	}
	const rawFeature = words[0];
	const feature = resolveFeatureName(rawFeature);
	if (!feature) {
		return {
			kind: "refuse",
			code: "UNKNOWN_FEATURE",
			feature: rawFeature,
			available: cliNames,
			message: `Unknown feature "${rawFeature}". Available: ${cliNames.join(", ")}`,
		};
	}
	const definition = FEATURES[feature];
	if (words.length === 1) {
		return {
			kind: "show",
			feature,
			state: values[feature],
			states: definition.states,
			message: `${definition.cliName}=${values[feature]} (${definition.states.join(" | ")})`,
		};
	}
	const checked = validateFeatureValue(feature, words[1]);
	if (!checked.ok) {
		return {
			kind: "refuse",
			code: "INVALID_FEATURE_STATE",
			feature,
			wanted: words[1],
			available: definition.states,
			message: `Invalid state "${words[1]}" for ${definition.cliName}. Available: ${definition.states.join(", ")}`,
		};
	}
	const text = words.slice(2).join(" ");
	return {
		kind: "set",
		feature,
		state: checked.value,
		previous: values[feature],
		text,
		message: `${definition.cliName}=${checked.value}`,
	};
}
