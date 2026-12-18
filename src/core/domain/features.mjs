// /herd feature switches:
// - `chinese`: on | off (default on)
// - `model <spec>`: subscope model spec in inherit | smol[:thinking] | @role[:thinking] | [provider/]model[:thinking]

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

const MODEL_STATES = Object.freeze(["inherit", "smol", "<provider/model>[:thinking]"]);

function freezeFeature(definition) {
	return Object.freeze({
		...definition,
		...(Array.isArray(definition.states)
			? { states: Object.freeze(definition.states.slice()) }
			: {}),
	});
}

export function parseModelSpec(raw) {
	if (typeof raw !== "string") {
		return {
			ok: false,
			code: "INVALID_MODEL_SPEC",
			message: "model spec must be a non-empty string. 模型规格必须是非空字符串，例如 inherit、smol:low 或 openai/gpt-5.4:high。",
		};
	}
	const trimmed = raw.trim();
	if (trimmed === "" || /\s/.test(trimmed)) {
		return {
			ok: false,
			code: "INVALID_MODEL_SPEC",
			message: `Invalid model spec "${raw}". Expected inherit, smol[:thinking], or [provider/]model[:thinking]. 用法示例：/herd model smol:low 或 /herd model openai/gpt-5.4:high。`,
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
				code: "INVALID_MODEL_SPEC",
				message: `Invalid thinking level in model spec "${trimmed}". Valid levels: ${[...VALID_THINKING_LEVELS].join(", ")}. 请检查冒号后的思考等级；示例：smol:low、openai/gpt-5.4:high。`,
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
	if (target.startsWith("@")) {
		const roleAlias = target.slice(1).toLowerCase();
		if (roleAlias === "" || roleAlias.includes("/")) {
			return {
				ok: false,
				code: "INVALID_MODEL_SPEC",
				message: `Invalid role alias in model spec "${trimmed}". 角色别名不能为空且不能包含 "/"；示例：@smol 或 @task:high。`,
			};
		}
		return Object.freeze({
			ok: true,
			kind: "role",
			roleAlias,
			provider: null,
			modelId: null,
			thinking,
			normalized: thinking ? `@${roleAlias}:${thinking}` : `@${roleAlias}`,
		});
	}

	const slash = target.indexOf("/");
	if (slash >= 0) {
		const provider = target.slice(0, slash);
		const modelId = target.slice(slash + 1);
		if (provider === "" || modelId === "") {
			return {
				ok: false,
				code: "INVALID_MODEL_SPEC",
				message: `Invalid provider/model in model spec "${trimmed}". 需要 provider/model 形式；示例：openai/gpt-5.4 或 openai/gpt-5.4:high。`,
			};
		}
		if (provider.toLowerCase() === "pi" && !modelId.includes("/")) {
			const roleAlias = modelId.toLowerCase();
			return Object.freeze({
				ok: true,
				kind: "role",
				roleAlias,
				provider: null,
				modelId: null,
				thinking,
				normalized: thinking ? `pi/${roleAlias}:${thinking}` : `pi/${roleAlias}`,
			});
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
	model: freezeFeature({
		kind: "model",
		cliName: "model",
		envKeys: Object.freeze(["HERD_MODEL", "HERD_MODEL_ASYNC", "HERD_ASYNC_MODEL"]),
		legacyKeys: Object.freeze(["asyncModel", "model.async"]),
		states: MODEL_STATES,
		fallback: "inherit",
	}),
});

export const FEATURE_NAMES = Object.freeze(Object.keys(FEATURES));

function validateFeatureValue(name, raw) {
	const definition = FEATURES[name];
	if (!definition) return { ok: false, value: null };
	if (definition.kind === "enum") {
		const value = typeof raw === "string" ? raw.trim().toLowerCase() : "";
		if (!definition.states.includes(value)) return { ok: false, value };
		return { ok: true, value };
	}
	if (definition.kind === "model") {
		const parsed = parseModelSpec(raw);
		return parsed.ok ? { ok: true, value: parsed.normalized } : { ok: false, value: String(raw ?? "") };
	}
	return { ok: false, value: null };
}

export function defaultFeatures() {
	const out = {};
	for (const name of FEATURE_NAMES) out[name] = FEATURES[name].fallback;
	return out;
}

function readFeatureFromSource(source, name) {
	const def = FEATURES[name];
	if (Object.hasOwn(source, name)) return source[name];
	if (def?.cliName && Object.hasOwn(source, def.cliName)) return source[def.cliName];
	if (Array.isArray(def?.legacyKeys)) {
		for (const key of def.legacyKeys) {
			if (Object.hasOwn(source, key)) return source[key];
		}
	}
	return undefined;
}

export function normalizeFeatures(input) {
	const source = input !== null && typeof input === "object" ? input : {};
	const out = {};
	for (const name of FEATURE_NAMES) {
		const raw = readFeatureFromSource(source, name);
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
		message: `Invalid state "${wanted}" for ${definition.cliName}. Available: ${available.join(", ")}. 请设置为 ${available.join(" / ")} 之一；也可用 /herd ${definition.cliName} ${feature === "model" ? "smol:low" : available[0]} 修改。`,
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
		} else if (Array.isArray(FEATURES[name]?.envKeys)) {
			for (const envKey of FEATURES[name].envKeys) {
				wanted = readEnv(env, envKey);
				if (wanted !== undefined) break;
			}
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
		const raw = readFeatureFromSource(explicit, name);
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

	if (words.length === 0) {
		return {
			kind: "list",
			message: FEATURE_NAMES.map((name) => `${FEATURES[name].cliName}=${values[name]}`).join(" "),
		};
	}

	const command = words[0].trim().toLowerCase();

	if (command === "chinese" || command === "model") {
		const definition = FEATURES[command];
		if (words.length === 1) {
			return {
				kind: "show",
				feature: command,
				state: values[command],
				states: definition.states,
				message: `${definition.cliName}=${values[command]} (${definition.states.join(" | ")})`,
			};
		}
		const checked = validateFeatureValue(command, words[1]);
		if (!checked.ok) {
			return {
				kind: "refuse",
				code: "INVALID_FEATURE_STATE",
				feature: command,
				wanted: words[1],
				available: definition.states,
				message: `Invalid state "${words[1]}" for ${definition.cliName}. Available: ${definition.states.join(", ")}. 请从可选值中选择；示例：/herd ${definition.cliName} ${command === "model" ? "smol:low" : definition.states[0]}。`,
			};
		}
		const text = words.slice(2).join(" ");
		return {
			kind: "set",
			feature: command,
			state: checked.value,
			previous: values[command],
			text,
			message: `${definition.cliName}=${checked.value}`,
		};
	}

	return {
		kind: "refuse",
		code: "UNKNOWN_FEATURE",
		feature: words[0],
		available: [...FEATURE_NAMES],
		message: `Unknown feature "${words[0]}". Available: ${FEATURE_NAMES.join(", ")}. 可用示例：/herd chinese off 或 /herd model smol:low。`,
	};
}
