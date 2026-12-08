// /herd feature switches: only `chinese` varies by session (on | off, default on).

function freezeFeature(definition) {
	return Object.freeze({
		...definition,
		states: Object.freeze(definition.states.slice()),
	});
}

export const FEATURES = Object.freeze({
	chinese: freezeFeature({
		states: ["off", "on"],
		fallback: "on",
	}),
});

export const FEATURE_NAMES = Object.freeze(Object.keys(FEATURES));

export function defaultFeatures() {
	const out = {};
	for (const name of FEATURE_NAMES) out[name] = FEATURES[name].fallback;
	return out;
}

export function normalizeFeatures(input) {
	const source = input !== null && typeof input === "object" ? input : {};
	const out = {};
	for (const name of FEATURE_NAMES) {
		const raw = Object.hasOwn(source, name) ? source[name] : undefined;
		const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
		out[name] = FEATURES[name].states.includes(value) ? value : FEATURES[name].fallback;
	}
	return out;
}

function readEnv(env, key) {
	if (!env || typeof env !== "object" || !Object.hasOwn(env, key)) return undefined;
	const value = env[key];
	if (value === undefined || value === null) return undefined;
	const text = String(value).trim().toLowerCase();
	return text === "" ? undefined : text;
}

function invalidState(feature, wanted) {
	const available = FEATURES[feature].states;
	return {
		ok: false,
		code: "INVALID_FEATURE_STATE",
		feature,
		wanted,
		available,
		message: `Invalid state "${wanted}" for ${feature}. Available: ${available.join(", ")}`,
	};
}

export function parseFeatureEnv(env = process.env) {
	const values = defaultFeatures();
	const explicit = {};
	for (const name of FEATURE_NAMES) {
		const upper = name.toUpperCase();
		let wanted = readEnv(env, `HERD_${upper}`);
		if (wanted === undefined) {
			const disabled = readEnv(env, `HERD_DISABLE_${upper}`);
			if (disabled === "1" || disabled === "true") wanted = "off";
		}
		if (wanted === undefined && name === "chinese") {
			wanted = readEnv(env, "HERD_CHINESE_REMINDER");
			if (wanted === undefined) {
				const legacyDisabled = readEnv(env, "HERD_DISABLE_CHINESE_REMINDER");
				if (legacyDisabled === "1" || legacyDisabled === "true") wanted = "off";
			}
		}
		if (wanted === undefined) continue;
		if (!FEATURES[name].states.includes(wanted)) return invalidState(name, wanted);
		values[name] = wanted;
		explicit[name] = wanted;
	}
	return { ok: true, values, explicit };
}

export function mergeFeatures(persisted, explicit) {
	const out = normalizeFeatures(persisted);
	if (explicit === null || typeof explicit !== "object") return out;
	for (const name of FEATURE_NAMES) {
		const raw = Object.hasOwn(explicit, name) ? explicit[name] : undefined;
		const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
		if (FEATURES[name].states.includes(value)) out[name] = value;
	}
	return out;
}

export function parseHerdCommand(args = "", current = {}) {
	const words = (Array.isArray(args) ? args : String(args ?? "").split(/\s+/))
		.map((word) => String(word))
		.filter((word) => word !== "");
	const values = normalizeFeatures(current);
	if (words.length === 0) {
		return {
			kind: "list",
			message: FEATURE_NAMES.map((name) => `${name}=${values[name]}`).join(" "),
		};
	}
	const feature = words[0];
	if (!Object.hasOwn(FEATURES, feature)) {
		return {
			kind: "refuse",
			code: "UNKNOWN_FEATURE",
			feature,
			available: FEATURE_NAMES,
			message: `Unknown feature "${feature}". Available: ${FEATURE_NAMES.join(", ")}`,
		};
	}
	const definition = FEATURES[feature];
	if (words.length === 1) {
		return {
			kind: "show",
			feature,
			state: values[feature],
			states: definition.states,
			message: `${feature}=${values[feature]} (${definition.states.join(" | ")})`,
		};
	}
	const state = words[1].toLowerCase();
	if (!definition.states.includes(state)) {
		return {
			kind: "refuse",
			code: "INVALID_FEATURE_STATE",
			feature,
			wanted: state,
			available: definition.states,
			message: `Invalid state "${state}" for ${feature}. Available: ${definition.states.join(", ")}`,
		};
	}
	const text = words.slice(2).join(" ");
	return {
		kind: "set",
		feature,
		state,
		previous: values[feature],
		text,
		message: `${feature}=${state}`,
	};
}
